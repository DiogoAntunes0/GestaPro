package com.example.CoreCommerce.repository;

import com.example.CoreCommerce.entity.RefreshToken;
import com.example.CoreCommerce.entity.Usuario;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.Optional;

public interface RefreshTokenRepository extends JpaRepository<RefreshToken, Long> {

    Optional<RefreshToken> findByToken(String tokenHash);

    @Modifying
    @Transactional
    @Query("update RefreshToken r set r.dataRevogacao = :agora " +
            "where r.usuario = :usuario and r.dataRevogacao is null")
    int revogarTodosDoUsuario(@Param("usuario") Usuario usuario, @Param("agora") Instant agora);
}