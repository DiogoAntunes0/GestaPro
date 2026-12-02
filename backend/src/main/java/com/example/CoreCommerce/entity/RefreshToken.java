package com.example.CoreCommerce.entity;

import jakarta.persistence.*;
import java.time.Instant;

@Entity
@Table(name = "refresh_tokens")
public class RefreshToken {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(optional = false, fetch = FetchType.LAZY)   // era @OneToOne
    @JoinColumn(name = "user_id", referencedColumnName = "id", nullable = false)
    private Usuario usuario;

    @Column(nullable = false, unique = true, length = 64)  // guarda o HASH SHA-256 (64 chars hex)
    private String token;

    @Column(nullable = false)
    private Instant dataExpiracao;

    private Instant dataRevogacao;                          // null = ativo

    public Long getId() { return id; }
    public void setId(Long id) { this.id = id; }

    public Usuario getUsuario() { return usuario; }
    public void setUsuario(Usuario usuario) { this.usuario = usuario; }

    public String getToken() { return token; }
    public void setToken(String token) { this.token = token; }

    public Instant getDataExpiracao() { return dataExpiracao; }
    public void setDataExpiracao(Instant dataExpiracao) { this.dataExpiracao = dataExpiracao; }

    public Instant getDataRevogacao() { return dataRevogacao; }
    public void setDataRevogacao(Instant dataRevogacao) { this.dataRevogacao = dataRevogacao; }
}